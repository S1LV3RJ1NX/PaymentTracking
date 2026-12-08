import { handleOAuthRequest } from "../lib/mcp/provider";
import type { McpEnv } from "../lib/mcp/types";

export const onRequest: PagesFunction<McpEnv> = (context) => handleOAuthRequest(context);
