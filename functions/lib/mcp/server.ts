import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/cfworker";
import type { McpEnv, McpProps } from "./types";
import { registerTools } from "./tools";

export function createMcpServer(env: McpEnv, props: McpProps): McpServer {
  const server = new McpServer(
    { name: "finance-tracker", version: "1.0.0" },
    {
      jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      instructions:
        "Finance tracker for an Indian freelancer (sole proprietor). Income comes from foreign clients via Skydo; " +
        "expenses are business or non-business. Financial years run April to March and are written like FY26-27. " +
        "All amounts are INR unless a currency is stated. Rows are identified by ids like Income-12 or Expenses-34.",
    },
  );
  registerTools(server, env, props);
  return server;
}

export const mcpApiHandler = {
  async fetch(request: Request, env: McpEnv, ctx: ExecutionContext): Promise<Response> {
    const props = (ctx as ExecutionContext & { props: McpProps }).props;
    const server = createMcpServer(env, props);
    // Stateless: a fresh server and transport per request, so no Durable Objects are needed.
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
} satisfies ExportedHandler<McpEnv>;
