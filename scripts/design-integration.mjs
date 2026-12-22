import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFile } from 'node:fs/promises';

const require = createRequire(import.meta.url);
function origin(value) {
  const url = new URL(value);
  if (url.origin !== value || !['https:', 'http:'].includes(url.protocol))
    throw Error('Specify an exact HTTP or HTTPS origin without a path.');
  return value;
}
export async function integrationBundle(factory, app, environment, revision) {
  if (!['staging', 'production', 'development'].includes(environment) || !revision)
    throw Error('Specify the deployment environment and revision.');
  return buildChat({
    stdin: {
      resolveDir: fileURLToPath(new URL('../src/components/', import.meta.url)),
      loader: 'tsx',
      contents: `
    import {createRoot} from 'react-dom/client';
    import {TimeyProjectChat} from './TimeyProjectChat';
    import {screenPath} from './screenCapture';
    function detect(event){
      if(event.source!==window.opener || event.origin!==import.meta.env.VITE_FACTORY_ORIGIN || event.data?.type!=='factory-probe')return;
      window.removeEventListener('message',detect);
      const host=document.createElement('div');
      host.dataset.factoryUi='';
      document.body.append(host);
      const root=createRoot(host);
      const render=()=>root.render(<TimeyProjectChat page={screenPath(location.pathname)}/>);
      render();
      window.addEventListener('popstate',render);
      window.navigation?.addEventListener('navigatesuccess',render);
    }
    if(location.origin===${JSON.stringify(origin(app))} && window.opener)window.addEventListener('message',detect);
  `,
    },
    define: {
      'import.meta.env': JSON.stringify({
        VITE_FACTORY_ORIGIN: origin(factory),
        VITE_FACTORY_ENVIRONMENT: environment,
        VITE_FACTORY_REVISION: revision,
        DEV: false,
      }),
    },
  });
}
async function buildChat({ define, ...options }) {
  const builder = createRequire(require.resolve('vite/package.json'))('esbuild');
  const result = await builder.build({
    ...options,
    define: { ...define, 'process.env.NODE_ENV': '"production"' },
    bundle: true,
    write: false,
    minify: true,
    jsx: 'automatic',
    loader: { '.css': 'text' },
  });
  return result.outputFiles[0].text;
}
let floatingBundle;
export async function serveFloatingChat(service, _request, response) {
  floatingBundle ??= buildChat({
    entryPoints: [fileURLToPath(new URL('../src/components/FactoryFloatingChat.tsx', import.meta.url))],
    format: 'esm',
    define: {
      'import.meta.env': JSON.stringify({
        VITE_FACTORY_ENVIRONMENT: 'Factory',
        VITE_FACTORY_REVISION: service.runtimeIdentity?.revision,
      }),
    },
  }).catch((error) => {
    floatingBundle = undefined;
    throw error;
  });
  const script = await floatingBundle;
  response.setHeader('Content-Type', 'text/javascript');
  response.end(script);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [factory, app, environment, revision, output] = process.argv.slice(2);
  if (!output) throw Error('Supply Factory origin, app origin, environment, revision and a new output filename.');
  await writeFile(output, await integrationBundle(factory, app, environment, revision), { flag: 'wx' });
}
