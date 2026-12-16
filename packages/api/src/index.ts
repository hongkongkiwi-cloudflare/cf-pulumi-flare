import { Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type { AppEnv, Env } from './env';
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

const app = new Hono<AppEnv>();

app.use('*', async (c, next) => {
  const requestId = c.req.header('x-request-id') ?? crypto.randomUUID();
  c.set('requestId', requestId);
  await next();
  c.header('X-Request-Id', requestId);
  c.header('X-Api-Version', c.env.API_VERSION ?? '0.1.0');
});

app.get('/', (c) =>
  c.json({
    name: 'cf-pulumi-flare',
    description: 'A Pulumi-compatible state and update backend on Cloudflare Workers.',
    version: c.env.API_VERSION ?? '0.1.0',
    docs: 'https://github.com/hongkongkiwi-cloudflare/cf-pulumi-flare',
  }),
);

app.route('/', meta);
app.route('/', user);
app.route('/', stacks);
app.route('/', insights);
app.route('/', automation);
app.route('/', tokens);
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
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(scanForDrift(env, 'cron'));
  },
} satisfies ExportedHandler<Env>;
