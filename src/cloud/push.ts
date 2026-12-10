import { getNeon } from "../server/neon.js";

type ExpoPushToken = string;

const isTokenList = (value: unknown): value is ExpoPushToken[] =>
  Array.isArray(value)
  && value.every((token) => typeof token === "string" && token.length > 0 && token.length <= 1024);

export const readPushTokens = async (): Promise<ExpoPushToken[]> => {
  const sql = getNeon();
  const rows = await sql`SELECT token FROM push_tokens ORDER BY token`;
  const tokens: unknown = rows.map((row: { token: unknown }) => row.token);
  if (!isTokenList(tokens)) throw new Error("Stored push tokens have an invalid format");
  return tokens;
};

export const registerPushToken = async (token: ExpoPushToken): Promise<boolean> => {
  const sql = getNeon();
  const rows = await sql`
    INSERT INTO push_tokens (token)
    VALUES (${token})
    ON CONFLICT (token) DO NOTHING
    RETURNING token
  `;
  return rows.length > 0;
};

export const sendPushNotification = async (
  title: string,
  body: string,
  data: Record<string, string | number>,
): Promise<void> => {
  const tokens = await readPushTokens();
  if (tokens.length === 0) return;

  const endpoint = process.env.EXPO_PUSH_ENDPOINT;
  if (!endpoint) throw new Error("EXPO_PUSH_ENDPOINT is not configured");
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch (error) {
    throw new Error("EXPO_PUSH_ENDPOINT is not a valid URL", { cause: error });
  }
  if (
    parsedEndpoint.protocol !== "https:"
    || parsedEndpoint.username
    || parsedEndpoint.password
  ) {
    throw new Error("EXPO_PUSH_ENDPOINT must be HTTPS without embedded credentials");
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (process.env.EXPO_PUSH_ACCESS_TOKEN) {
    headers.Authorization = `Bearer ${process.env.EXPO_PUSH_ACCESS_TOKEN}`;
  }
  for (let index = 0; index < tokens.length; index += 100) {
    const messages = tokens.slice(index, index + 100).map((token) => ({
      to: token,
      title,
      body,
      data,
      sound: "default",
    }));
    const response = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new Error(`Push gateway returned HTTP ${response.status}`);
    }
    const result: unknown = await response.json();
    if (typeof result === "object" && result !== null && "data" in result) {
      const tickets = (result as { data?: unknown }).data;
      if (
        Array.isArray(tickets)
        && tickets.some((ticket) =>
          typeof ticket === "object"
          && ticket !== null
          && "status" in ticket
          && ticket.status !== "ok"
        )
      ) {
        throw new Error("Push gateway rejected one or more notifications");
      }
    }
  }
};
