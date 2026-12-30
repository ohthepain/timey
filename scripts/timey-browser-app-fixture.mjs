import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import autoprefixer from 'autoprefixer';
import tailwindcss from 'tailwindcss';
import { createServer } from 'vite-plus';

export async function startTimeyApp(root, accounts) {
  const offline = 'postgresql://fixture:fixture@127.0.0.1:1/fixture';
  Object.assign(process.env, {
    DATABASE_URL: accounts ? accounts.db + '?schema=domain' : offline,
    AUTH_DATABASE_URL: accounts?.db ?? offline,
    BETTER_AUTH_SECRET: 'timey-factory-browser-check-secret-without-accounts',
    BETTER_AUTH_URL: accounts ? `http://127.0.0.1:${accounts.port}` : 'http://127.0.0.1',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1',
    SMTP_FROM: 'fixture@example.test',
    SMTP_SECURE: 'false',
  });
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASSWORD;
  const timey = await createServer({
    root,
    mode: accounts ? 'test' : 'development',
    server: {
      host: '127.0.0.1',
      hmr: accounts ? { overlay: false } : undefined,
      watch: { ignored: ['**/.issues/**'] },
      port: accounts?.port ?? 0,
      strictPort: Boolean(accounts),
      fs: { allow: [root, realpathSync(join(root, 'node_modules'))] },
    },
    css: {
      postcss: { plugins: [tailwindcss({ content: [join(root, 'src/**/*.{js,jsx,ts,tsx}')] }), autoprefixer()] },
    },
  });
  await timey.listen();
  return timey;
}
