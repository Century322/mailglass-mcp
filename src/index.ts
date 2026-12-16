#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { MailGlassClient } from './client.js'
import { registerTools } from './tools.js'

const server = new McpServer({
  name: 'mailglass-mcp',
  version: '0.1.0',
})

registerTools(server, new MailGlassClient())

const transport = new StdioServerTransport()
await server.connect(transport)

if (!process.env.MAILGLASS_API_TOKEN) {
  console.error(
    'mailglass-mcp: MAILGLASS_API_TOKEN is not set — tools will return a clear error until it is provided. ' +
      'Get a free token at https://mail.dygc.email (console → API Tokens, or POST /v1/onboard for agents).',
  )
}
