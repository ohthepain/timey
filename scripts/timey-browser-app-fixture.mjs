import { join } from 'node:path';
import { realpathSync } from 'node:fs';
import autoprefixer from 'autoprefixer';
import tailwindcss from 'tailwindcss';
import { createServer } from 'vite-plus';

export async function startTimeyApp(root) {
  Object.assign(process.env, {
    DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture',
    AUTH_DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture',
    BETTER_AUTH_SECRET: 'timey-factory-browser-check-secret-without-accounts',
    BETTER_AUTH_URL: 'http://127.0.0.1',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '1',
    SMTP_FROM: 'fixture@example.test',
    SMTP_SECURE: 'false',
  });
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASSWORD;
  const timey = await createServer({
    root,
    server: {
      host: '127.0.0.1',
      watch: { ignored: ['**/.issues/**'] },
      port: 0,
      fs: { allow: [root, realpathSync(join(root, 'node_modules'))] },
    },
    css: {
      postcss: { plugins: [tailwindcss({ content: [join(root, 'src/**/*.{js,jsx,ts,tsx}')] }), autoprefixer()] },
    },
  });
  await timey.listen();
  return timey;
}
