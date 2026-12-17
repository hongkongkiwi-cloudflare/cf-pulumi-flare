import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppEnv, Env } from './env';
import { runCleanup } from './lib/cleanup';
import { ApiError, errorBody } from './lib/errors';
import { admin } from './routes/admin';
import { automation, scanForDrift } from './routes/automation';
import { cryptoRoutes } from './routes/crypto';
import { insights } from './routes/insights';
import { meta } from './routes/meta';
import { stacks } from './routes/stacks';
import { tokens } from './routes/tokens';
import { updates } from './routes/updates';
import { user } from './routes/user';
import { webhooks } from './routes/webhooks';

const API_VERSION = '0.2.0';
const app = new Hono<AppEnv>();

app.use('*', async (c, next) => {
  const incoming = c.req.header('x-request-id')?.trim();
  const requestId =
    incoming && incoming.length <= 128 && /^[A-Za-z0-9._-]+$/.test(incoming)
      ? incoming
      : crypto.randomUUID();
  c.set('requestId', requestId);
  await next();
  c.header('X-Request-Id', requestId);
  c.header('X-Api-Version', c.env.API_VERSION ?? API_VERSION);
  if (c.req.path.startsWith('/api/')) {
    c.header('Cache-Control', 'no-store');
  }
});

app.get('/', (c) =>
  c.json({
    name: 'cf-pulumi-flare',
    description: 'A Pulumi-compatible state and update backend on Cloudflare Workers.',
    version: c.env.API_VERSION ?? API_VERSION,
    docs: 'https://github.com/hongkongkiwi-cloudflare/cf-pulumi-flare',
  }),
);

app.route('/', meta);
app.route('/', user);
app.route('/', stacks);
app.route('/', insights);
app.route('/', automation);
app.route('/', tokens);
app.route('/', webhooks);
app.route('/', admin);
app.route('/', cryptoRoutes);
app.route('/', updates);

app.notFound((c) => c.json(errorBody(404, 'not found'), 404));

app.onError((error, c) => {
  if (error instanceof ApiError) {
    return c.json(errorBody(error.status, error.message), error.status as ContentfulStatusCode);
  }
  console.error('unhandled error', error);
  return c.json(errorBody(500, 'internal server error'), 500);
});

export default {
  fetch: app.fetch,
  scheduled(controller, env, ctx) {
    if (controller.cron === '7 3 * * *') {
      ctx.waitUntil(
        runCleanup(env).then(
          (report) => console.log('scheduled cleanup', report),
          (error) => console.error('scheduled cleanup failed', error),
        ),
      );
      return;
    }
    ctx.waitUntil(scanForDrift(env, 'cron'));
  },
} satisfies ExportedHandler<Env>;
