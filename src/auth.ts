import { requestUrl } from "obsidian";
import * as http from "http";
import { randomBytes, createHash } from "crypto";
import type { GoogleTokenResponse, GoogleAboutResponse } from "./types";

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_ABOUT_URL = "https://www.googleapis.com/drive/v3/about";
const SCOPES = "https://www.googleapis.com/auth/drive.readonly";

export class GoogleAuthorizationError extends Error {
  constructor() { super("Google authorization expired or was revoked. Reconnect to Google Drive."); }
}
export class CredentialSessionError extends Error {
  constructor() { super("Could not save the replacement refresh token in 1Password. Unlock the app and check item access, then retry."); }
}
export class GoogleRequestError extends Error {
  constructor() { super("Could not reach Google Drive. Check your connection and retry."); }
}

export class AuthFlowError extends Error {
  constructor(public readonly reason: "denied" | "timeout" | "listener" | "canceled") { super(reason); }
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface AuthResult {
  tokens: AuthTokens;
  email: string;
}

export async function startAuthFlow(
  clientId: string,
  clientSecret: string,
  signal?: AbortSignal
): Promise<AuthResult> {
  const verifier = randomBytes(32).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const check = () => { if (signal?.aborted) throw new AuthFlowError("canceled"); };
  check();
  const { code, redirectUri } = await listenForAuthCode(clientId, state, challenge, signal);
  check();
  const tokens = await exchangeCodeForTokens(code, clientId, clientSecret, redirectUri, verifier);
  check();
  if (!tokens.accessToken) throw new Error("Google did not return an access token.");
  const email = await fetchUserEmail(tokens.accessToken);
  check();
  return { tokens, email };
}

function listenForAuthCode(
  clientId: string, state: string, challenge: string, signal?: AbortSignal
): Promise<{ code: string; redirectUri: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let redirectUri = "";
    const finish = (error?: Error, code?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      server.close();
      if (error) reject(error); else resolve({ code: code!, redirectUri });
    };
    const cancel = () => finish(new AuthFlowError("canceled"));
    const server = http.createServer((req: http.IncomingMessage, res: http.ServerResponse) => {
      let url: URL;
      try { url = new URL(req.url ?? "", "http://127.0.0.1"); }
      catch { res.writeHead(400); res.end(); return; }
      const params = url.searchParams;
      if (settled || req.method !== "GET" || (req.url ?? "").split("?")[0] !== "/oauth2callback" ||
          params.getAll("state").length !== 1 || params.get("state") !== state ||
          params.getAll("code").length > 1 || params.getAll("error").length > 1 ||
          (!!params.get("code") === !!params.get("error"))) {
        res.writeHead(400); res.end(); return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<html><body><p>You can close this tab and return to Obsidian.</p></body></html>");
      if (params.get("error")) finish(new AuthFlowError("denied"));
      else finish(undefined, params.get("code")!);
    });
    const timer = setTimeout(() => finish(new AuthFlowError("timeout")), 120_000);
    server.on("error", () => finish(new AuthFlowError("listener")));
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) { cancel(); return; }
    try { server.listen(0, "127.0.0.1", () => {
      if (settled) return;
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : 0;
      redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
      const authUrl = new URL(GOOGLE_AUTH_URL);
      authUrl.searchParams.set("client_id", clientId);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("scope", SCOPES);
      authUrl.searchParams.set("access_type", "offline");
      authUrl.searchParams.set("prompt", "consent");
      authUrl.searchParams.set("state", state);
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      try { window.open(authUrl.toString()); }
      catch { finish(new Error("Could not open Google authorization.")); }
    }); } catch { finish(new AuthFlowError("listener")); }
  });
}

async function exchangeCodeForTokens(
  code: string,
  clientId: string,
  clientSecret: string,
  redirectUri: string,
  verifier: string
): Promise<AuthTokens> {
  const response = await requestUrl({
    url: GOOGLE_TOKEN_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
      code_verifier: verifier,
    }).toString(),
  });
  const data = response.json as GoogleTokenResponse;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? "",
    expiresAt: Date.now() + data.expires_in * 1000,
  };
}

export async function refreshAccessToken(
  refreshToken: string,
  clientId: string,
  clientSecret: string
): Promise<{ accessToken: string; expiresAt: number; refreshToken?: string }> {
  const response = await requestUrl({
    url: GOOGLE_TOKEN_URL,
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    throw: false,
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "refresh_token",
    }).toString(),
  });
  if (response.status >= 400) {
    if (response.status === 400 && (response.json as { error?: string })?.error === "invalid_grant") throw new GoogleAuthorizationError();
    throw new GoogleRequestError();
  }
  const data = response.json as GoogleTokenResponse;
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000,
    refreshToken: data.refresh_token,
  };
}

async function fetchUserEmail(accessToken: string): Promise<string> {
  const response = await requestUrl({
    url: `${DRIVE_ABOUT_URL}?fields=user`,
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = response.json as GoogleAboutResponse;
  const email = data.user?.emailAddress;
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new Error("Google did not return a valid account identity.");
  return email;
}

export async function getValidAccessToken(
  accessToken: string | null,
  refreshToken: string | null,
  tokenExpiry: number | null,
  clientId: string,
  clientSecret: string,
  onRefresh: (accessToken: string, expiresAt: number) => void
): Promise<string> {
  if (!accessToken || !refreshToken) {
    throw new Error("Not authenticated. Please connect to Google Drive.");
  }
  if (tokenExpiry && Date.now() < tokenExpiry - 60_000) {
    return accessToken;
  }
  const refreshed = await refreshAccessToken(
    refreshToken,
    clientId,
    clientSecret
  );
  onRefresh(refreshed.accessToken, refreshed.expiresAt);
  return refreshed.accessToken;
}
