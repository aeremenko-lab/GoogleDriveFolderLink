import { spawn } from "child_process";
import { access } from "fs/promises";
import * as path from "path";
import { homedir } from "os";
import { randomBytes } from "crypto";

export interface CredentialRefs { accountId: string; vaultId: string; itemId: string }
export interface Credentials { clientId: string; clientSecret: string; refreshToken: string | null }
interface ItemField { id?: string; label?: string; value?: string; type?: string; purpose?: string }
interface Item { id?: string; category?: string; fields?: ItemField[]; [key: string]: unknown }

function validateRefs(refs: CredentialRefs): void {
  if (![refs.accountId, refs.vaultId, refs.itemId].every((v) => /^[a-zA-Z0-9]{26}$/.test(v)))
    throw new Error("Enter valid 1Password account, vault, and item IDs.");
}

// Never search PATH: another executable there could impersonate the CLI.
export async function resolveOp(
  platform = process.platform,
  home = homedir(),
  probe = access
): Promise<string> {
  if (platform !== "win32") throw new Error("1Password integration requires Windows.");
  const candidates = [
    path.win32.join("C:\\Program Files", "1Password CLI", "op.exe"),
    path.win32.join(home, "AppData", "Local", "Microsoft", "WinGet", "Packages", "AgileBits.1Password.CLI_Microsoft.Winget.Source_8wekyb3d8bbwe", "op.exe"),
  ];
  for (const executable of candidates) {
    try { await probe(executable); return executable; } catch { /* try the next trusted location */ }
  }
  throw new Error("1Password CLI was not found in a supported location. Install the CLI and enable desktop app integration.");
}

export function runOp(executable: string, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toUpperCase().startsWith("OP_")) delete env[key];
    env.OP_BIOMETRIC_UNLOCK_ENABLED = "true";
    const child = spawn(executable, args, { shell: false, windowsHide: true, env, stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = [];
    let outputBytes = 0;
    let done = false;
    const finish = (error?: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(new Error(error)); else resolve(Buffer.concat(output).toString("utf8"));
    };
    const timer = setTimeout(() => { child.kill(); finish("1Password request timed out. Unlock the desktop app and retry."); }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      outputBytes += chunk.length;
      if (outputBytes > 1024 * 1024) { child.kill(); finish("1Password response was too large."); return; }
      output.push(chunk);
    });
    child.stderr.on("data", () => { /* discard provider output */ });
    child.on("error", () => finish("Could not start 1Password CLI. Check its installation."));
    child.on("close", (code) => finish(code === 0 ? undefined : "1Password request failed. Unlock the desktop app and check item access, then retry."));
    child.stdin.on("error", () => { /* reported by close */ });
    child.stdin.end(input);
  });
}

function parseItem(raw: string, refs: CredentialRefs): { item: Item; credentials: Credentials } {
  let item: Item;
  try { item = JSON.parse(raw) as Item; } catch { throw new Error("1Password returned an invalid item."); }
  if (!item || item.id !== refs.itemId || item.category !== "API_CREDENTIAL" || !Array.isArray(item.fields))
    throw new Error("Select the dedicated API Credential item in 1Password.");
  const names = ["client_id", "client_secret", "refresh_token"];
  for (const field of item.fields) {
    if ((field.type || "").toUpperCase().includes("PASSKEY") || (field as Record<string, unknown>).passkey ||
      (!names.includes(field.label || "") && field.type === "CONCEALED" && field.value))
      throw new Error("The 1Password item contains unrelated secrets or passkeys. Use a dedicated item.");
  }
  const read = (name: string): string | null => {
    const found = item.fields!.filter((field) => field.label === name);
    if (found.length > 1) throw new Error("The 1Password item has duplicate credential fields.");
    return found[0]?.value || null;
  };
  const clientId = read("client_id"), clientSecret = read("client_secret"), refreshToken = read("refresh_token");
  if (!clientId || !clientSecret) throw new Error("The 1Password item must contain client_id and client_secret fields.");
  return { item, credentials: { clientId, clientSecret, refreshToken } };
}

export class CredentialStore {
  private executable: string | null = null;
  constructor(private refs: CredentialRefs, private runner = runOp, private resolver = resolveOp) { validateRefs(refs); }
  private async invoke(args: string[], input?: string): Promise<string> {
    this.executable ??= await this.resolver();
    return this.runner(this.executable, args, input);
  }
  private args(command: string): string[] { return ["item", command, this.refs.itemId, "--account", this.refs.accountId, "--vault", this.refs.vaultId, "--format", "json"]; }
  async read(): Promise<Credentials> { return parseItem(await this.invoke(this.args("get")), this.refs).credentials; }
  async writeRefreshToken(token: string | null, check: () => void = () => {}): Promise<Credentials> {
    check();
    const { item } = parseItem(await this.invoke(this.args("get")), this.refs);
    check();
    const fields = item.fields!;
    const index = fields.findIndex((field) => field.label === "refresh_token");
    if (token === null) { if (index >= 0) fields.splice(index, 1); }
    else if (index >= 0) fields[index].value = token;
    else {
      const existingIds = new Set(fields.map((field) => field.id?.toLowerCase()).filter((id): id is string => !!id));
      const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
      let id = "";
      for (let attempt = 0; attempt < 10; attempt++) {
        id = Array.from(randomBytes(26), (byte) => alphabet[byte & 31]).join("");
        if (!existingIds.has(id)) break;
        id = "";
      }
      if (!id) throw new Error("Could not generate a unique 1Password field ID. Retry.");
      fields.push({ id, label: "refresh_token", type: "CONCEALED", value: token });
    }
    await this.invoke(this.args("edit"), JSON.stringify(item));
    check();
    const result = await this.read();
    check();
    if (result.refreshToken !== token) throw new Error("1Password could not verify the saved refresh token. Retry.");
    return result;
  }
}
