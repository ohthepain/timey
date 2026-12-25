export const bossCompatibilityChecks = [
  [
    'boss-metadata-publication',
    '--test',
    '--test-name-pattern=^Update Branch block(s publish admission and completion in two Git metadata commits| publication failure leaves no local execution or shared claim)$',
    'scripts/project-stores-flow.check.mjs',
  ],
  ['boss-merge-browser', 'scripts/flow-browser.mjs', '--ci-part=2', '--live-verification', '--merge-target-update'],
];

export const ciSuites = {
  early: { name: 'Early checks', checks: ['fallow', 'typecheck'] },
  'non-browser-1': {
    name: 'Non-browser tests 1',
    previousName: 'Non-browser tests (1/3)',
    checks: ['factory'],
    factoryShard: '1/3',
  },
  'non-browser-2': {
    name: 'Non-browser tests 2',
    previousName: 'Non-browser tests (2/3)',
    checks: ['factory'],
    factoryShard: '2/3',
  },
  'non-browser-3': {
    name: 'Non-browser tests 3',
    previousName: 'Non-browser tests (3/3)',
    checks: ['factory'],
    factoryShard: '3/3',
  },
  'non-browser-app': {
    name: 'Non-browser tests 4',
    previousName: 'Non-browser tests (2b/2)',
    checks: ['tests', 'build'],
  },
  'flow-browser-1-workspace': {
    name: 'Flow browser 5',
    previousName: 'Flow browser (1a workspace/2)',
    checks: ['flow-browser'],
    flowPart: '1a-workspace',
  },
  'flow-browser-1': {
    name: 'Flow browser 1',
    previousName: 'Flow browser (1a/2)',
    checks: ['flow-browser'],
    flowPart: '1a-inbox',
  },
  'flow-browser-1b-project': {
    name: 'Flow browser 6',
    checks: ['flow-browser'],
    flowPart: '1b-project',
  },
  'flow-browser-1b': {
    name: 'Flow browser 2',
    previousName: 'Flow browser (1b/2)',
    checks: ['flow-browser'],
    flowPart: '1b-issues',
  },
  'flow-browser-2': {
    name: 'Flow browser 3',
    previousName: 'Flow browser (2a/2)',
    checks: ['flow-browser'],
    flowPart: '2a',
  },
  'flow-browser-2b': {
    name: 'Flow browser 4',
    previousName: 'Flow browser (2b/2)',
    checks: ['flow-browser'],
    flowPart: '2b',
  },
  'flow-browser-smoke': { name: 'Factory browser smoke', checks: ['browser'] },
  'timey-browser': { name: 'Timey browser', checks: ['timey-browser'] },
};

export const flowSuiteParts = Object.entries(ciSuites).flatMap(([name, { flowPart }]) =>
  flowPart ? [[name, flowPart]] : []
);
export const requiredCiSuites = Object.keys(ciSuites).filter((id) => !ciSuites[id].flowPart);
export const localDeliveryChecks = ['factory', 'typecheck', 'tests', 'build'];

export const prRepairPaths = ['.github/pr-repair-tests', '.github/pr-repair-tests.json'];
export const bossStartupCheck = 'boss-preflight-startup';
export const bossStartupRecord = 'factory-listener-fixtures';
export const prRepairRecordPath = (name) => prRepairPaths[0] + '/' + name + '.json';
export const bossBrowserChecks = [
  [
    'boss-preflight-browser-classic-scrollbar',
    'boss-97ef0fc9-project-discuss',
    { TIMEY_FLOW_BROWSER_CLASSIC_SCROLLBAR: '1' },
  ],
  ['boss-preflight-browser-sidebar-cleanup', 'boss-97ef0fc9-sidebar-labels-seal'],
  ['boss-preflight-browser-inbox', 'boss-97ef0fc9-inbox-execution-status'],
  ['boss-preflight-browser-import-readiness', 'flow-issue-nicknames'],
];

const suiteIdsByName = new Map(
  Object.entries(ciSuites).flatMap(([id, { name, previousName }]) =>
    previousName
      ? [
          [name, id],
          [previousName, id],
        ]
      : [[name, id]]
  )
);

export const ciSuiteId = (name) => suiteIdsByName.get(name);

export const ciSuiteNames = new Set([
  ...suiteIdsByName.keys(),
  'Non-browser tests (2/2)',
  'Flow browser (1/2)',
  'Flow browser (2/2)',
  'Classic Factory browser',
  'Non-browser tests',
  'Flow browser',
]);
