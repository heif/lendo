// Tests run inside the Workers runtime with a real local D1 (all migrations applied). `npm test`
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
  plugins: [cloudflareTest({
    wrangler: { configPath: './wrangler.jsonc' },
    remoteBindings: false, /* the AI binding lives at Cloudflare; tests stay fully local */
    miniflare: { bindings: {
      TEST_MIGRATIONS: await readD1Migrations('./migrations'),
      /* made-up test secrets: nothing here reaches Stripe, Linq or Twilio */
      SESSION_SECRET: 'test-session', STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: 'whsec_test', LINQ_WEBHOOK_SECRET: 'whsec_' + Buffer.from('linq-test-secret').toString('base64'), TWILIO_AUTH_TOKEN: 'twilio-test',
    } },
  })],
  test: { setupFiles: ['./test/setup.ts'], include: ['test/**/*.test.ts'] },
}));
