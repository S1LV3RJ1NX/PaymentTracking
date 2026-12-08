import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env, Role } from "../types";

export interface McpEnv extends Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
}

export interface McpProps {
  username: string;
  role: Role;
}
