import { get, put } from "@vercel/blob";

const PUSH_TOKENS_PATH = "netguard/push-tokens.json";

type ExpoPushToken = string;

const isTokenList = (value: unknown): value is ExpoPushToken[] =>
  Array.isArray(value)
  && value.every((token) => typeof token === "string" && token.length > 0 && token.length <= 1024);

export const readPushTokens = async (): Promise<ExpoPushToken[]> => {
  const result = await get(PUSH_TOKENS_PATH, { access: "private", useCache: false });
  if (!result) return [];
  if (result.statusCode !== 200 || !result.stream) {
    throw new Error("Push token storage could not be read");
  }
  const tokens: unknown = await new Response(result.stream).json();
  if (!isTokenList(tokens)) throw new Error("Stored push tokens have an invalid format");
  return tokens;
};

export const registerPushToken = async (token: ExpoPushToken): Promise<boolean> => {
  const storedTokens = await readPushTokens();
  const tokens = [...new Set(storedTokens)];
  const registered = tokens.includes(token);
  if (!registered) tokens.push(token);
  if (registered && tokens.length === storedTokens.length) return false;
  await put(PUSH_TOKENS_PATH, JSON.stringify(tokens), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
    cacheControlMaxAge: 0,
  });
  return !registered;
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
