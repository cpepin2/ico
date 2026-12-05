/**
 * MCP protocol handling over JSON-RPC 2.0.
 *
 * Stateless: every request carries everything needed, so a POST gets a
 * single JSON response and no session state is kept between calls. That
 * suits Workers, where each request may hit a different isolate.
 */

import { TOOL_DEFINITIONS, runTool, describeToolError } from './tools.js';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const SERVER_INFO = {
  name: 'instagram-connector',
  title: 'Instagram (read-only)',
  version: '1.0.0',
};

const ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
};

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

function failure(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id, error };
}

function textResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function textError(message) {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

/**
 * Handle one JSON-RPC message.
 * @returns {Promise<object|null>} The response, or null for a notification.
 */
export async function handleMessage(message, { getClient }) {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) {
    return failure(null, ERROR_CODES.invalidRequest, 'Request must be a JSON-RPC object.');
  }

  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;

  if (typeof method !== 'string') {
    return isNotification ? null : failure(id, ERROR_CODES.invalidRequest, 'Missing "method".');
  }

  // Notifications get no response at all.
  if (method.startsWith('notifications/')) return null;

  switch (method) {
    case 'initialize': {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      return result(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Read-only access to one Instagram Business account. Call instagram_get_profile to see which account is connected, instagram_list_posts to browse posts newest-first, instagram_search_posts to find posts by caption text or filters, and instagram_get_post for a single post\'s full caption and carousel images. This server cannot publish, edit, or delete anything.',
      });
    }

    case 'ping':
      return result(id, {});

    case 'tools/list':
      return result(id, {
        tools: TOOL_DEFINITIONS.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations,
        })),
      });

    case 'tools/call': {
      const name = params?.name;
      if (typeof name !== 'string') {
        return failure(id, ERROR_CODES.invalidParams, 'tools/call requires a "name".');
      }
      if (!TOOL_DEFINITIONS.some((tool) => tool.name === name)) {
        return failure(id, ERROR_CODES.methodNotFound, `Unknown tool: ${name}`);
      }
      // A failing tool returns isError content, not a JSON-RPC error, so
      // Claude can read the reason and adjust instead of just seeing a fault.
      try {
        const client = await getClient();
        const payload = await runTool(name, params?.arguments ?? {}, client);
        return result(id, textResult(payload));
      } catch (error) {
        return result(id, textError(describeToolError(error)));
      }
    }

    // Not declared in capabilities, but answered politely for clients that probe.
    case 'resources/list':
      return result(id, { resources: [] });
    case 'resources/templates/list':
      return result(id, { resourceTemplates: [] });
    case 'prompts/list':
      return result(id, { prompts: [] });

    default:
      return failure(id, ERROR_CODES.methodNotFound, `Method not supported: ${method}`);
  }
}

/** Handle a parsed request body, which may be a single message or a batch. */
export async function handleRpcPayload(payload, context) {
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return failure(null, ERROR_CODES.invalidRequest, 'Batch must not be empty.');
    }
    const responses = [];
    for (const message of payload) {
      const response = await handleMessage(message, context);
      if (response) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleMessage(payload, context);
}

export { ERROR_CODES, failure };
