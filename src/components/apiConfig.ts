export type NetguardApiConfig = {
  base: string;
  key: string;
  controlKey: string;
};

export const apiConfig = (): NetguardApiConfig => {
  const runtime = globalThis as typeof globalThis & {
    __NETGUARD_CONFIG__?: { apiBaseUrl?: string; apiKey?: string; controlKey?: string };
  };
  const base = (
    runtime.__NETGUARD_CONFIG__?.apiBaseUrl
    || process.env.EXPO_PUBLIC_API_BASE_URL
    || process.env.EXPO_PUBLIC_API_BASE
    || ""
  ).trim().replace(/\/$/, "");
  const key = (
    runtime.__NETGUARD_CONFIG__?.apiKey
    || process.env.EXPO_PUBLIC_NETGUARD_API_KEY
    || process.env.EXPO_PUBLIC_API_KEY
    || ""
  ).trim();
  const controlKey = (
    runtime.__NETGUARD_CONFIG__?.controlKey
    || process.env.EXPO_PUBLIC_CONTROL_API_KEY
    || key
  ).trim();
  return { base, key, controlKey: controlKey || key };
};
