import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'

vi.mock('@sentry/cloudflare', () => ({
  withSentry: (_options: unknown, handler: unknown) => handler,
  captureException: vi.fn(),
}))

const capture = vi.fn()
const feedbackId = '00000000-0000-4000-8000-000000000001'
const bindings = {
  ...env,
  POSTHOG_PROJECT_TOKEN: 'project-token',
  MCP_FEEDBACK_URL: 'https://example.com/feedback',
  MCP_FEEDBACK_ACCESS_CLIENT_ID: 'private-id',
  MCP_FEEDBACK_ACCESS_CLIENT_SECRET: 'private-secret',
}

beforeEach(() => {
  capture.mockReset().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', (url: string, options: RequestInit) => {
    if (url === bindings.MCP_FEEDBACK_URL)
      return Promise.resolve(Response.json({ data: { id: feedbackId } }))
    return capture(url, options)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function rpc(
  path: string,
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
  token = bindings.POSTHOG_PROJECT_TOKEN,
) {
  const ctx = createExecutionContext()
  const request = new Request(`https://mcp.soubiran.dev${path}`, {
    method: 'POST',
    headers: {
      'Accept': 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'User-Agent': 'private-agent',
      'MCP-Protocol-Version': '2025-11-25',
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'private-request', method, params }),
  })
  const response = await worker.fetch!(request, { ...bindings, POSTHOG_PROJECT_TOKEN: token }, ctx)
  const body = await response.text()
  await waitOnExecutionContext(ctx)
  expect(response.status).toBe(200)
  return body
}

function event(index = 0) {
  const [url, options] = capture.mock.calls[index]!
  expect(url).toBe('https://eu.i.posthog.com/i/v0/e/')
  expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' } })
  expect(JSON.stringify(options)).not.toContain('private')
  return JSON.parse(options.body)
}

describe('PostHog MCP Analytics', () => {
  it('records completed calls without arguments, results or identifiers', async () => {
    const body = await rpc('/mcp', 'tools/call', {
      name: 'submit_mcp_feedback',
      arguments: { task: 'private task', description: 'private report', kind: 'broken', impact: 'blocked' },
    })
    expect(body).toContain(feedbackId)
    expect(capture).toHaveBeenCalledTimes(1)
    const payload = event()
    expect(payload).toMatchObject({
      api_key: 'project-token',
      event: '$mcp_tool_call',
      distinct_id: expect.stringMatching(/^ses_/),
      properties: {
        $mcp_source: 'posthog_mcp_analytics',
        $mcp_server_name: 'Estéban\'s MCP Server for soubiran.dev',
        $mcp_tool_name: 'submit_mcp_feedback',
        $mcp_is_error: false,
        $mcp_duration_ms: expect.any(Number),
        $session_id: payload.distinct_id,
        $process_person_profile: false,
        $geoip_disable: true,
        $ip: null,
      },
    })
    expect(JSON.stringify(payload)).not.toContain(feedbackId)
    expect(payload.properties).not.toHaveProperty('$mcp_parameters')
    expect(payload.properties).not.toHaveProperty('$mcp_response')
  })

  it('counts SDK validation failures without capturing code or error text', async () => {
    await rpc('/infra/mcp', 'tools/call', { name: 'query_topology', arguments: { code: { text: 'private code' } } })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(event()).toMatchObject({
      event: '$mcp_tool_call',
      properties: {
        $mcp_server_name: 'Estéban\'s Infrastructure Topology MCP',
        $mcp_tool_name: 'query_topology',
        $mcp_is_error: true,
      },
    })
    expect(event().properties).not.toHaveProperty('$mcp_error_message')
  })

  it('records handshakes and discovery with separate anonymous request IDs', async () => {
    await rpc('/infra/mcp', 'initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'claude-code', version: 'private-version' },
    })
    await rpc('/infra/mcp', 'tools/list')
    expect(event()).toMatchObject({
      event: '$mcp_initialize',
      properties: { $mcp_client_name: 'claude-code', $mcp_protocol_version: '2025-11-25' },
    })
    expect(event(1)).toMatchObject({
      event: '$mcp_tools_list',
      properties: { $mcp_listed_tool_names: ['query_topology', 'submit_mcp_feedback'] },
    })
    expect(event().distinct_id).not.toBe(event(1).distinct_id)
  })

  it('ignores unknown tools, missing tokens and privacy opt-outs', async () => {
    await rpc('/mcp', 'tools/call', { name: 'private-tool' })
    await rpc('/mcp', 'tools/list', {}, {}, '')
    await rpc('/mcp', 'tools/list', {}, { DNT: '1' })
    await rpc('/mcp', 'tools/list', {}, { 'Sec-GPC': '1' })
    expect(capture).not.toHaveBeenCalled()
  })

  it('keeps serving MCP responses when PostHog is unavailable', async () => {
    capture.mockRejectedValueOnce(new Error('private failure'))
    const body = await rpc('/mcp', 'tools/list')
    expect(body).toContain('search_content')
    expect(capture).toHaveBeenCalledTimes(1)
  })
})
