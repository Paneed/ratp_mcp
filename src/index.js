#!/usr/bin/env node

import { randomUUID } from 'node:crypto';
import * as z from 'zod/v4';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

const DEFAULT_NAVITIA_BASE_URL = 'https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia';

function getRequiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function getEnvCsv(name) {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return undefined;
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length ? parts : undefined;
}

function joinUrl(baseUrl, path) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const p = String(path).startsWith('/') ? String(path) : `/${path}`;
  return `${base}${p}`;
}

function appendQueryParams(url, query) {
  if (!query) return;
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) continue;
        url.searchParams.append(key, String(item));
      }
      continue;
    }
    url.searchParams.append(key, String(value));
  }
}

function getNavitiaHeaders() {
  const token = getRequiredEnv('NAVITIA_TOKEN');
  const authHeaderName = process.env.NAVITIA_AUTH_HEADER ?? 'apikey';
  const prefix = process.env.NAVITIA_PREFIX ?? '';
  const authValue = prefix ? `${prefix} ${token}` : token;
  return {
    accept: 'application/json',
    [authHeaderName]: authValue,
  };
}

async function navitiaGet({ path, query }) {
  const baseUrl = process.env.NAVITIA_BASE_URL ?? DEFAULT_NAVITIA_BASE_URL;
  const url = new URL(joinUrl(baseUrl, path));
  appendQueryParams(url, query);

  const res = await fetch(url, {
    method: 'GET',
    headers: getNavitiaHeaders(),
  });

  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    url: url.toString(),
    body,
  };
}

function requireBearerAuth(req, res, next) {
  const expected = process.env.MCP_AUTH_TOKEN;
  if (!expected) {
    next();
    return;
  }
  const authorization = req.headers.authorization;
  const ok = authorization === `Bearer ${expected}`;
  if (!ok) {
    res.status(401).json({
      error: 'unauthorized',
    });
    return;
  }
  next();
}

function createServer() {
  const server = new McpServer(
    {
      name: 'ratp-mcp',
      version: '0.1.0',
    },
    { capabilities: { logging: {} } },
  );

  const QueryValue = z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.array(z.union([z.string(), z.number(), z.boolean()])),
  ]);
  const Query = z.record(QueryValue).optional();

  server.registerTool(
    'navitia-get',
    {
      description: 'GET an arbitrary Navitia endpoint. Path is relative to NAVITIA_BASE_URL.',
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe("Example: '/journeys' or '/places'")
          .refine((p) => p.startsWith('/'), { message: 'path must start with /' }),
        query: Query.describe('Querystring params (values may be string/number/bool or arrays)'),
      },
    },
    async ({ path, query }) => {
      const result = await navitiaGet({ path, query });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'navitia-journeys',
    {
      description: 'Wrapper for GET /journeys (itineraries).',
      inputSchema: {
        from: z.string().describe("Origin (Navitia URI or coord), e.g. '2.294481;48.858370'"),
        to: z.string().describe("Destination (Navitia URI or coord), e.g. '2.333333;48.866667'"),
        datetime: z.string().optional().describe('Datetime as string (API-dependent format)'),
        datetime_represents: z.string().optional().describe("Usually 'departure' or 'arrival'"),
        query: Query.describe('Extra query params merged into the request'),
      },
    },
    async ({ from, to, datetime, datetime_represents, query }) => {
      const merged = {
        ...(query ?? {}),
        from,
        to,
      };
      if (datetime !== undefined) merged.datetime = datetime;
      if (datetime_represents !== undefined) merged.datetime_represents = datetime_represents;

      const result = await navitiaGet({ path: '/journeys', query: merged });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  server.registerTool(
    'navitia-places',
    {
      description: 'Wrapper for GET /places (search).',
      inputSchema: {
        q: z.string().describe('Search query, e.g. station name'),
        type: z.string().optional().describe('Optional type filter (API-dependent)'),
        query: Query.describe('Extra query params merged into the request'),
      },
    },
    async ({ q, type, query }) => {
      const merged = {
        ...(query ?? {}),
        q,
      };
      if (type !== undefined) merged.type = type;

      const result = await navitiaGet({ path: '/places', query: merged });
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  return server;
}

async function main() {
  getRequiredEnv('NAVITIA_TOKEN');

  const host = process.env.MCP_HOST ?? '0.0.0.0';
  const port = process.env.MCP_PORT ? Number(process.env.MCP_PORT) : 3000;
  const allowedHosts = getEnvCsv('MCP_ALLOWED_HOSTS');

  const app = createMcpExpressApp({ host, allowedHosts });
  app.get('/healthz', (_req, res) => res.status(200).send('ok'));
  app.use(requireBearerAuth);

  const sessions = new Map();

  // Streamable HTTP (optional)
  app.all('/mcp', async (req, res) => {
    try {
      const sessionId = req.headers['mcp-session-id'];
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        const entry = sessions.get(sessionId);
        if (!entry || !(entry.transport instanceof StreamableHTTPServerTransport)) {
          res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found' },
            id: null,
          });
          return;
        }
        await entry.transport.handleRequest(req, res, req.body);
        return;
      }

      if (req.method === 'POST' && isInitializeRequest(req.body)) {
        const server = createServer();
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid) => {
            sessions.set(sid, { transport, server });
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) sessions.delete(sid);
          server.close().catch(() => undefined);
        };
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
    } catch (err) {
      console.error('Error handling /mcp request:', err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  });

  // Deprecated SSE transport (what n8n MCP Client Tool asks for)
  app.get('/sse', async (req, res) => {
    try {
      const transport = new SSEServerTransport('/messages', res);
      const server = createServer();
      sessions.set(transport.sessionId, { transport, server });

      res.on('close', () => {
        sessions.delete(transport.sessionId);
        transport.close().catch(() => undefined);
        server.close().catch(() => undefined);
      });

      await server.connect(transport);
    } catch (err) {
      console.error('Error handling /sse request:', err);
      if (!res.headersSent) {
        res.status(500).send('Internal server error');
      }
    }
  });

  app.post('/messages', async (req, res) => {
    try {
      const sessionId = req.query.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) {
        res.status(400).send('Missing sessionId');
        return;
      }
      const entry = sessions.get(sessionId);
      if (!entry || !(entry.transport instanceof SSEServerTransport)) {
        res.status(404).send('No transport found for sessionId');
        return;
      }
      await entry.transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      console.error('Error handling /messages request:', err);
      if (!res.headersSent) {
        res.status(500).send('Internal server error');
      }
    }
  });

  app.listen(port, host, (error) => {
    if (error) {
      console.error('Failed to start server:', error);
      process.exit(1);
    }
    console.log(`ratp-mcp listening on http://${host}:${port}`);
    console.log(`SSE endpoint (n8n): http://${host}:${port}/sse`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
