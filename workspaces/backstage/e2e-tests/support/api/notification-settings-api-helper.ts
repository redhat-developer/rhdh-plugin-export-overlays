import { Page, expect } from "@playwright/test";
import { AuthApiHelper } from "@red-hat-developer-hub/e2e-test-utils/helpers";
import { NOTIFICATIONS_API_ORIGIN } from "./notifications-helper";

const EMAIL_CHANNEL_ID = "Email";

interface TopicSetting {
  id: string;
  enabled: boolean;
}

interface OriginSetting {
  id: string;
  enabled: boolean;
  topics?: TopicSetting[];
}

interface ChannelSetting {
  id: string;
  enabled?: boolean;
  origins: OriginSetting[];
}

interface NotificationSettings {
  channels: ChannelSetting[];
}

function withEmailOriginState(
  origins: OriginSetting[],
  enabled: boolean,
): OriginSetting[] {
  if (origins.some((origin) => origin.id === NOTIFICATIONS_API_ORIGIN)) {
    return origins.map((origin) =>
      origin.id === NOTIFICATIONS_API_ORIGIN
        ? {
            ...origin,
            enabled,
            topics: origin.topics?.map((topic) => ({ ...topic, enabled })),
          }
        : origin,
    );
  }

  return [
    ...origins,
    {
      id: NOTIFICATIONS_API_ORIGIN,
      enabled,
      topics: [],
    },
  ];
}

const TOKEN_FETCH_ATTEMPTS = 3;
const TOKEN_FETCH_BACKOFF_MS = 1_000;
const TRANSIENT_SOCKET_ERROR = /socket hang up|ECONNRESET|ETIMEDOUT/;

export class NotificationSettingsApiHelper {
  // Reused across calls so cleanup in a `finally` does not need a second
  // /api/auth/oidc/refresh round trip; session tokens outlive a test.
  private token?: string;

  constructor(private readonly page: Page) {}

  private async getToken(): Promise<string> {
    if (this.token) {
      return this.token;
    }

    // AuthApiHelper.getToken() takes no request options, so transient socket
    // errors on the refresh call are retried here.
    for (let attempt = 1; ; attempt++) {
      try {
        const token: string = await new AuthApiHelper(this.page).getToken();
        this.token = token;
        return token;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (
          attempt >= TOKEN_FETCH_ATTEMPTS ||
          !TRANSIENT_SOCKET_ERROR.test(message)
        ) {
          throw error;
        }
        await new Promise((resolve) =>
          setTimeout(resolve, TOKEN_FETCH_BACKOFF_MS),
        );
      }
    }
  }

  private async authHeaders(): Promise<Record<string, string>> {
    const token = await this.getToken();

    return {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
  }

  async setEmailChannelEnabled(enabled: boolean) {
    const headers = await this.authHeaders();
    const settingsResponse = await this.page.request.get(
      "/api/notifications/settings",
      { headers, maxRetries: 2 },
    );
    expect(
      settingsResponse.ok(),
      `get notification settings failed (${settingsResponse.status()}): ${await settingsResponse.text()}`,
    ).toBeTruthy();

    const settings = (await settingsResponse.json()) as NotificationSettings;
    const emailChannel = settings.channels.find(
      (channel) => channel.id === EMAIL_CHANNEL_ID,
    );

    expect(
      emailChannel,
      `Expected "${EMAIL_CHANNEL_ID}" channel in notification settings`,
    ).toBeDefined();

    const updatedSettings: NotificationSettings = {
      channels: settings.channels.map((channel) =>
        channel.id === EMAIL_CHANNEL_ID
          ? {
              ...channel,
              origins: withEmailOriginState(emailChannel!.origins, enabled),
            }
          : channel,
      ),
    };

    const updateResponse = await this.page.request.post(
      "/api/notifications/settings",
      {
        headers,
        data: updatedSettings,
        maxRetries: 2,
      },
    );
    expect(
      updateResponse.ok(),
      `update notification settings failed (${updateResponse.status()}): ${await updateResponse.text()}`,
    ).toBeTruthy();

    await expect
      .poll(
        async () => {
          const response = await this.page.request.get(
            "/api/notifications/settings",
            { headers, maxRetries: 2 },
          );
          if (!response.ok()) {
            return false;
          }

          const currentSettings =
            (await response.json()) as NotificationSettings;
          const email = currentSettings.channels.find(
            (channel) => channel.id === EMAIL_CHANNEL_ID,
          );
          const origin = email?.origins.find(
            (entry) => entry.id === NOTIFICATIONS_API_ORIGIN,
          );

          return origin?.enabled === enabled;
        },
        {
          timeout: 10_000,
          message: `Expected Email notifications from ${NOTIFICATIONS_API_ORIGIN} to be ${enabled ? "enabled" : "disabled"}`,
        },
      )
      .toBe(true);
  }
}
