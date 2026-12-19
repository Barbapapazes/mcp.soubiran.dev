import type { TransportSendOptions } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCErrorResponse, JSONRPCMessage, JSONRPCResultResponse, RequestId } from '@modelcontextprotocol/sdk/types.js'
import type { WorkerTransportOptions } from 'agents/mcp'
import { ErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js'
import { WorkerTransport } from 'agents/mcp'

// Never use a caller-supplied tool name or client identifier as an analytics dimension.
const tools = {
  content: ['list_pages', 'get_page', 'search_content', 'submit_mcp_feedback'],
  infrastructure: ['query_topology', 'submit_mcp_feedback'],
}

const clients = ['claude-code', 'claude-ai', 'claude-desktop', 'chatgpt', 'codex', 'codex-mcp-client', 'cursor', 'vscode', 'gemini-cli']

function clientFamily(value: unknown) {
  if (typeof value !== 'string')
    return
  const name = value.split('/', 1)[0].toLowerCase()
  return clients.find(client => client === name)
}

interface AnalyticsOptions {
  corsOptions: WorkerTransportOptions['corsOptions']
  ctx: ExecutionContext
  token: string
  info: { name: string, version: string }
  source: keyof typeof tools
}

interface PendingRequest {
  event: '$mcp_initialize' | '$mcp_tools_list' | '$mcp_tool_call'
  tool?: string
  client?: string
  startedAt: number
  timestamp: number
}

// The MCP handler is stateless. Use a fresh anonymous session per HTTP request,
// not a cookie, a caller-provided session header or a fingerprint.
function newSession() {
  const time = Date.now().toString(16).padStart(12, '0')
  return `ses_${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`
}

async function capture(token: string, request: PendingRequest, session: string, properties: Record<string, unknown>) {
  try {
    const response = await fetch('https://eu.i.posthog.com/i/v0/e/', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: token,
        event: request.event,
        uuid: crypto.randomUUID(),
        timestamp: new Date(request.timestamp).toISOString(),
        distinct_id: session,
        properties: {
          ...properties,
          $session_id: session,
          $mcp_source: 'posthog_mcp_analytics',
          $mcp_interface: 'mcp',
          $process_person_profile: false,
          $geoip_disable: true,
          $ip: null,
        },
      }),
    })
    if (!response.ok)
      console.error('PostHog rejected capture', response.status)
    await response.body?.cancel()
  }
  catch {
    // Network errors may retain the project token. Never log the exception.
    console.error('PostHog unavailable')
  }
}

// Observe JSON-RPC before SSE serialization, including failures from SDK validation.
// The SDK chains the existing onmessage callback when it connects the transport.
export class AnalyticsTransport extends WorkerTransport {
  private readonly pending = new Map<RequestId, PendingRequest>()
  private readonly session = newSession()
  private readonly client?: string
  private readonly protocol?: string

  constructor(private readonly analytics: AnalyticsOptions, headers: Headers) {
    super({ corsOptions: analytics.corsOptions })
    this.client = clientFamily(headers.get('User-Agent'))
    this.protocol = SUPPORTED_PROTOCOL_VERSIONS.find(version => version === headers.get('MCP-Protocol-Version'))

    this.onmessage = (message) => {
      if (!('method' in message) || !('id' in message))
        return

      const timing = { startedAt: performance.now(), timestamp: Date.now() }
      if (message.method === 'initialize') {
        const client = message.params?.clientInfo
        const name = client && typeof client === 'object' && 'name' in client ? clientFamily(client.name) : undefined
        this.pending.set(message.id, { ...timing, event: '$mcp_initialize', client: name })
      }
      else if (message.method === 'tools/list') {
        this.pending.set(message.id, { ...timing, event: '$mcp_tools_list' })
      }
      else if (message.method === 'tools/call') {
        const tool = tools[analytics.source].find(name => name === message.params?.name)
        if (tool)
          this.pending.set(message.id, { ...timing, event: '$mcp_tool_call', tool })
      }
    }
  }

  override send(message: JSONRPCMessage, options?: TransportSendOptions) {
    try {
      if ('result' in message || 'error' in message)
        this.recordResponse(message)
    }
    catch {
      // Analytics must not interfere with sending the original MCP response.
      console.error('Unable to schedule PostHog capture')
    }
    return super.send(message, options)
  }

  private recordResponse(message: JSONRPCResultResponse | JSONRPCErrorResponse) {
    if (message.id === undefined)
      return
    const request = this.pending.get(message.id)
    if (!request)
      return
    this.pending.delete(message.id)

    const { ctx, token, info, source } = this.analytics
    const result = 'result' in message ? message.result : undefined
    const failed = 'error' in message || result?.isError === true
    const validation = 'error' in message && message.error.code === ErrorCode.InvalidParams
    const protocol = SUPPORTED_PROTOCOL_VERSIONS.find(version => version === result?.protocolVersion)
    const listed = result?.tools
    ctx.waitUntil(capture(token, request, this.session, {
      $mcp_server_name: info.name,
      $mcp_server_version: info.version,
      $mcp_client_name: request.client ?? this.client,
      $mcp_protocol_version: protocol ?? this.protocol,
      $mcp_duration_ms: Math.round(performance.now() - request.startedAt),
      $mcp_is_error: failed,
      ...(failed && { $mcp_error_type: validation ? 'validation' : 'tool_error' }),
      ...(request.tool && { $mcp_tool_name: request.tool, $mcp_resource_name: request.tool }),
      ...(Array.isArray(listed) && { $mcp_listed_tool_names: tools[source].filter(name => listed.some(tool => tool.name === name)) }),
    }))
  }
}
