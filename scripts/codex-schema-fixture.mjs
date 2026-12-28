import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const codexSchemaFixture = `if(args.includes('--version')) {console.log('codex-cli 0.167.1');process.exit(0);}
if(args.includes('generate-json-schema')) {
  const dir=args.at(-1),v2=join(dir,'v2');
  mkdirSync(v2);
  const methods=['account/read','account/login/start','account/login/cancel','model/list','account/rateLimits/read','thread/start','thread/resume','turn/start','turn/interrupt'];
  writeFileSync(join(dir,'ClientRequest.json'),JSON.stringify({oneOf:methods.map(method=>({properties:{method:{enum:[method]}}}))}));
  writeFileSync(join(v2,'LoginAccountParams.json'),JSON.stringify({oneOf:[{properties:{type:{enum:['apiKey','chatgpt','chatgptDeviceCode']}}}]}));
  writeFileSync(join(v2,'ThreadStartParams.json'),JSON.stringify({properties:{environments:{},runtimeWorkspaceRoots:{},selectedCapabilityRoots:{},dynamicTools:{}}}));
  process.exit(0);
}
`;

const cli = `import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const args=process.argv.slice(2);
${codexSchemaFixture}`;

export function installCodexFixture(t, root) {
  const path = process.env.PATH;
  process.env.PATH = root + ':' + path;
  t.after(() => {
    process.env.PATH = path;
  });
  function replace(incompatible) {
    const source = incompatible ? cli.replace('turn/interrupt', 'unsupported') : cli;
    writeFileSync(join(root, 'codex'), '#!' + process.execPath + '\n' + source, { mode: 0o700 });
  }
  replace(false);
  return replace;
}
