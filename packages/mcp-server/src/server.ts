/**
 * MCP Server for CodeGraph
 * Implements Model Context Protocol for AI assistant integration
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { createLogger, toErrorMessage } from '@codegraph/logger';
import { getTools, handleToolCall, staticTools } from './tools/router';
import { knowledgeReply } from './knowledge-reply';
import { knowledgeHandlers } from './tools/knowledge';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { version: SERVER_VERSION } = require('../package.json') as { version: string };

const logger = createLogger({ namespace: 'MCP:Server' });

// ============================================================================
// MCP Server Class
// ============================================================================

/**
 * CodeGraph MCP Server
 * Exposes code graph tools via the Model Context Protocol
 */
export class CodeGraphMCPServer {
  private server: Server;
  private isRunning = false;

  constructor() {
    this.server = new Server(
      {
        name: 'codegraph-mcp-server',
        version: SERVER_VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.setupHandlers();
  }

  /**
   * Set up MCP protocol handlers
   */
  private setupHandlers(): void {
    // List available tools - with dynamic context when possible
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      logger.debug('Listing available tools');
      try {
        const tools = await getTools();
        return { tools: tools as Tool[] };
      } catch (error) {
        logger.warn('Using static tools', { error });
        return { tools: staticTools as Tool[] };
      }
    });

    // Handle tool calls
    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;
      logger.info('Tool call received', { tool: name });

      try {
        const knowledge = name === 'knowledge' || Object.hasOwn(knowledgeHandlers,name);
        const {details,...input}=args ?? {};
        if (knowledge && details !== undefined && typeof details !== 'boolean')
          return {content:[{type:'text',text:JSON.stringify({error:'Invalid details flag'})}],isError:true};
        const result = await handleToolCall(name, knowledge ? input : args ?? {});
        return {
          content: [
            {
              type: 'text' as const,
              text: knowledge ? knowledgeReply(result,details===true) : typeof result === 'string' ? result : JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        const errorMessage = toErrorMessage(error);
        logger.error('Tool call failed', { tool: name, error: errorMessage });
        return {
          content: [
            {
              type: 'text' as const,
              text: `Error: ${errorMessage}`,
            },
          ],
          isError: true,
        };
      }
    });
  }

  /**
   * Start the MCP server with stdio transport
   */
  async start(): Promise<void> {
    if (this.isRunning) {
      logger.warn('Server is already running');
      return;
    }

    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    this.isRunning = true;

    logger.info('CodeGraph MCP Server started', {
      name: 'codegraph-mcp-server',
      version: SERVER_VERSION,
      transport: 'stdio',
    });

    // Server started: config sync handled by tools on first use
  }

  /**
   * Stop the server
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      return;
    }

    await this.server.close();
    this.isRunning = false;
    logger.info('MCP Server stopped');
  }
}

// ============================================================================
// Factory Function
// ============================================================================

/**
 * Create and configure an MCP server instance
 */
export function createMCPServer(): CodeGraphMCPServer {
  return new CodeGraphMCPServer();
}
