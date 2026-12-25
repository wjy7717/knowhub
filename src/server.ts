import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { getEngine } from './engine.js';
import { createTools, type ToolDeps } from './tools.js';

/** 当前工作区：KNOWHUB_WORKSPACE 注入（宿主清单 env.AGENT_IM... 已废，扩展清单注入 KNOWHUB_WORKSPACE），缺省 cwd。 */
export function resolveWorkspace(): string {
  const v = process.env.KNOWHUB_WORKSPACE;
  return v !== undefined && v.trim() !== '' ? v : process.cwd();
}

/** 构造 knowhub MCP server 并注册 14 个 memory_* 工具（deps 可注入便于离线测试）。 */
export function createKnowhubServer(deps?: Partial<ToolDeps>): McpServer {
  const server = new McpServer(
    {
      name: 'knowhub',
      version: '0.1.0',
    },
    {
      capabilities: { tools: {} },
    },
  );
  const fullDeps: ToolDeps = {
    workspace: deps?.workspace ?? resolveWorkspace(),
    getEngine: deps?.getEngine ?? getEngine,
    ...(deps?.home !== undefined ? { home: deps.home } : {}),
    ...(deps?.now !== undefined ? { now: deps.now } : {}),
    ...(deps?.projectKey !== undefined ? { projectKey: deps.projectKey } : {}),
    ...(deps?.drained !== undefined ? { drained: deps.drained } : {}),
  };
  for (const def of createTools(fullDeps)) {
    server.registerTool(
      def.name,
      { description: def.description, inputSchema: def.schema.shape },
      async (args) => {
        const out = await def.handler(args);
        return { content: [{ type: 'text' as const, text: JSON.stringify(out) }] };
      },
    );
  }
  return server;
}

async function main(): Promise<void> {
  const server = createKnowhubServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error('knowhub: fatal error', err);
    process.exit(1);
  });
}
