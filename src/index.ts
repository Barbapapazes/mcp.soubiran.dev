import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import * as Sentry from '@sentry/cloudflare'
import { createMcpHandler } from 'agents/mcp'
import { createWorkersLogger } from 'evlog/workers'
import { shapeError } from './error-context'
import { AnalyticsTransport } from './posthog'
import { registerContentTools } from './tools/content'
import { registerFeedbackTool } from './tools/feedback'
import { registerTopologyTools } from './tools/topology'
import { SITE_URL } from './utils'

function handleMcp(request: Request, env: Env, ctx: ExecutionContext, route: string) {
  const topology = route === '/infra/mcp'
  const info = {
    name: topology ? 'Estéban\'s Infrastructure Topology MCP' : 'Estéban\'s MCP Server for soubiran.dev',
    version: '1.0.0',
  }
  const server = new McpServer(info)

  if (topology)
    registerTopologyTools(server, env)
  else
    registerContentTools(server, env)

  const source = topology ? 'infrastructure' : 'content'
  registerFeedbackTool(server, env, source)

  const corsOptions = { origin: env.CORS_ALLOWED_ORIGIN }
  const collect = env.POSTHOG_PROJECT_TOKEN && request.method === 'POST'
    && request.headers.get('DNT') !== '1' && request.headers.get('Sec-GPC') !== '1'

  const options = collect
    ? { transport: new AnalyticsTransport({ corsOptions, ctx, token: env.POSTHOG_PROJECT_TOKEN, info, source }, request.headers) }
    : { corsOptions }

  return createMcpHandler(server, { route, ...options })(request, env, ctx)
}

export default Sentry.withSentry(
  env => ({
    dsn: env.SENTRY_DSN,
    dataCollection: {
      userInfo: false,
      httpBodies: [],
    },
  }),
  {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
      const url = new URL(request.url)
      const startedAt = performance.now()
      const log = createWorkersLogger(request, { executionCtx: ctx })

      let response: Response
      let outcome: 'success' | 'http_error' | 'internal_error'

      try {
        if (url.pathname === '/.well-known/openai-apps-challenge') {
          response = new Response('TDwUyOcyufhOWyEr7ZNrPlWMP07hOvF5528GqXCk6Mk', {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          })
        }
        else if (url.pathname === '/mcp' || url.pathname === '/infra/mcp') {
          response = await handleMcp(request, env, ctx, url.pathname)
        }
        else {
          response = Response.redirect(SITE_URL, 302)
        }
        outcome = response.ok ? 'success' : 'http_error'
      }
      catch (error) {
        Sentry.captureException(error)
        log.setLevel('error')
        log.set({ mcp: { errorCode: 'MCP_HANDLER_FAILED', error: shapeError(error) } })
        outcome = 'internal_error'
        response = new Response('Internal Server Error', { status: 500 })
      }

      log.set({
        request: { durationMs: Math.round(performance.now() - startedAt) },
        mcp: { route: url.pathname === '/mcp' || url.pathname === '/infra/mcp', outcome },
      })
      log.emit()
      return response
    },
  } satisfies ExportedHandler<Env>,
)
